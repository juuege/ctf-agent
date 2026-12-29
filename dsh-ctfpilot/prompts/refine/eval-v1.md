【题库精炼 · 评价 · trial {{trial}}】

下面是同一道已解题的知识描述变体（含现役基准 v0）。逐个评价并各自提交，每个变体一次调用：
  ablation { action: "eval-submit", trial: "{{trial}}", variant: "<vid>", json: "{...}" }
json 形如：{"verdict":"pass|concern|fail","score":0.0~1.0,"defects":["定位+理由",…],"complexity_note":"O(…)","note":"…"}
维度：① 正确性风险——会不会把快解 agent 带向错误答案；② 达标性——信号是否真比现役敏锐、链路是否更短；③ 复杂度——主操作（检索/判定）标 O(…)；④ 表达质量——抗截断、判断条件无歧义。
verdict=fail 是一票否决，只用于真正确性风险；风格不满用 concern。
{{user_prompt_line}}
{{variant_blocks}}
全部变体各提交一次后收工。