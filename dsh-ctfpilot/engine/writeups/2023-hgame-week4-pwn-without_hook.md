# HGAME 2023 week4 without_hook——UAF + largebin attack + house of cat（无 hook 版 glibc IO）

- 题型: pwn
- 题目: without_hook（HGAME 2023 Week4 Pwn）
- 识别信号: 题名暗示 hook 已废（glibc ≥2.34 __free_hook/__malloc_hook 移除）、程序存在 UAF（free 后指针未清仍可写）、需要 IO 相关函数触发（puts 等进 IO 链）
- 核心技术链: UAF 泄 libc 与堆地址、largebin attack 往 _IO_list_all 写入可控堆地址、伪造 IO_FILE（vtable）走 house of cat——调用链 _IO_wfile_seekoff → _IO_switch_to_wget_mode → _IO_WOVERFLOW 跳到 system/约束跳板
- 失败原因: 面板堆题先想 tcache poison + __free_hook（本题 glibc 版本无 hook 白干）、largebin attack 写入目标没选 _IO_list_all、vtable 伪造不满足 glibc 2.35+ 的 vtable 合法性检查（需用 _IO_wfile_jumps 内偏移的合法跳板）
- 可迁移模式: glibc ≥2.34 堆题通用收尾：任意写 → 改 IO 链头部（_IO_list_all 或 stderr）→ 伪造 wide vatable (_IO_wfile_jumps+mold) → 触发 exit/puts/ scanf 缓冲；house of cat 是 house of apple 家族在 2.35+ 的主力
- 变体预测: house of apple 2 / emma、exit_funcs 改写、TLS dtor_list
- 标签: 识别信号=无hook版本堆题+UAF+IO触发函数；陷阱类型=还打free_hook+vtable检查；可迁移模式=_IO_list_all+wide vtable mold；变体预测=house of apple/exit_funcs/TLS
- 结果: SOLVED（人工复盘学习，来源 CSDN weixin_73290593 hgame-2023-week4）
- flag: （remote 已关；wp 记录了完整调用链与脚本结构）

## 解法

步骤: ①UAF 读 largebin chunk 泄 libc 基址与堆地址
步骤: ②largebin attack：把可控堆地址写进 _IO_list_all（或 stderr 指针）
步骤: ③伪造 _IO_FILE_plus：flags 合法 + wide_data(_wide_vtable 指向 _IO_wfile_jumps 偏移) + 约束字段满足 _IO_wfile_seekoff 分支
步骤: ④触发 IO（puts/exit）走 _IO_wfile_seekoff → _IO_switch_to_wget_mode → _IO_WOVERFLOW(fp) → system("/bin/sh") 或 setcontext 跳板

## 一得

glibc 2.34+ 的 hook 移除把堆利用的终点推向 IO 结构——「任意写一个可控地址 + 能泄双基址 + 有 IO 出口」三点齐备，house of cat 苹果家族就是新的 free_hook；题目名 without_hook 本身就是版本提示。
