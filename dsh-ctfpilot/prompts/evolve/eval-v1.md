【系统演进 · 评价 · trial {{trial}} · 目标 {{target}}】

评价对象是 harness/预设/插件自身的候选变更（diff 形态）。每个候选变体单独评价一次：
  ablation { action: "eval-submit", trial: "{{trial}}", variant: "<vid>", json: "{...}" }
json 形如：{"verdict":"pass|concern|fail","score":0.0~1.0,"defects":["文件+定位+理由",…],"complexity_note":"O(…)","note":"…"}
对于每个候选：读它的 staging 文件（payload.files[].staging）并与生产同名文件（payload.files[].rel 相对插件根 {{plugins_root}}）对比。
维度：① 正确性风险——会不会引入 bug 功能/破坏既有能力（对照 incumbent）；② 达标性——是否真达成 intent 声称的改进；③ 复杂度——变更后的主导操作标 O(…)（用 complexity_note）；④ 可回滚性与变更卫生。
verdict=fail 是一票否决：仅当候选会导致错误行为/坏功能时使用。
{{user_prompt_line}}
{{variant_blocks}}
每个候选各提交一次后收工。