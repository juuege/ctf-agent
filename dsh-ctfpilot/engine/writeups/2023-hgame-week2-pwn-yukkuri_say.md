# HGAME 2023 week2 yukkuri_say——非栈上格式化字符串（bss 缓冲）改 GOT

- 题型: pwn
- 题目: yukkuri_say（HGAME 2023 Week2 Pwn，64 位 / Canary+NX / 无 PIE）
- 识别信号: 主交互 printf 原样回显（非格式化），输入 N/n 退出循环时才给一次 "gift" 格式化字符串；str 存于 **bss 段**（非栈上格式化字符串）、buf 长度不足以溢出
- 核心技术链: 循环内长输入残留在栈上做**两段式地址泄露**（先 0xe0+8 泄 libc，再 0xf8+8 泄栈地址）、gift 的格式化串任意写（%hhn/%hn 按目标值升序分次写）、printf GOT 改 system + 返回地址改回 gift 触发 printf('/bin/sh')→system('/bin/sh')
- 失败原因: 想直接ROP（buf太小）、忽略栈内容不清空的性质（循环输入残留即泄露窗口）、%n 参数序按大小排序漏掉（后面的写包含前面的计数必须相减）、只改 printf 低2字节时 system 高位不一致（需 %hhn 低字节 + %hn 中字节两段）
- 可迁移模式: 非栈格式化字符串三板斧：①泄露窗口在「栈残留」的循环输入 ②任意写在 gift/最后一次 printf ③写目标优先 GOT（printf→system 一箭双雕，函数自身触发）。多个 %hn 相减构造：`%n1$c%8$hhn + %(n2-n1)$c%9$hn + %(n3-n2)$c%10$hn`
- 变体预测: str 也在栈上（栈格式化，改返回地址直接 ROP）、PIE 开启（需先泄 exe 基址）、full RELRO（GOT 不可写，转向 __malloc_hook/exit_funcs）
- 标签: 识别信号=回显非格式化+gift环节格式化+bss缓冲；陷阱类型=buf太小放弃ROP思路漏+%n计数相减漏；可迁移模式=两段泄露+GOT改system+multi-hn相减；变体预测=栈格式化/full RELRO
- 结果: SOLVED（人工复盘学习，来源 cnblogs.com/sheeep HGAME 2023 Week2 YukkuriSay）
- flag: （remote 已关，exp 可对本地 libc-2.31 复现）

## 解法

步骤: ①循环里填 a*0xe0+8 字节 → recvuntil 出残字节后泄 libc 基址（减 setbuffer 偏移）
步骤: ②再一轮 a*0xf8+8 泄 stack 地址
步骤: ③gift 前（循环还在）布栈：p64(printf_got) + p64(stack_addr+280) + p64(printf_got+1)
步骤: ④gift 输入 %sys1$c%8$hhn + %(gift-sys1)$c%9$hn + %(sys2-gift)$c%10$hn ——一次写 system 低字节、返回地址低2字节（回 gift）、system 中2字节
步骤: ⑤程序回落 gift 再收一次输入 → '/bin/sh' 触发 system

## 一得

非栈上格式化字符串的关键洞察是「循环输入的栈残留」——主路径看似无洞，但残留在栈上的长输入就是泄露窗口；printf→system 的 GOT 改写自带触发器（后续任何 printf 都变 system）。
