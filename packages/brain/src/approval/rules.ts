/**
 * approval 模块给模型的规则提示。
 *
 * 只说模型需要知道的两件事：有些调用要等人批（run 会暂停，不是出错）；被拒的调用不要换个写法再试。
 * 不写"等待期间别重复调用"（一转审批即暂停，等人决定期间不会再问模型）与过期说明（背景由过期那一刻的结果文案给出）：
 * 2026-12-15 真模型对照（spikes/approval-wording-live）带不带过期常驻句模型都会重新发起审批，跑数见全景图核心设计决策。
 * 英文：与其他模块的规则片段一致，规则提示对英语模型最稳；宿主可用 `rules` 选项替换或关闭。
 */
export const APPROVAL_RULES = `## Tool permissions
- Some tool calls require human approval before they run. When that happens the run pauses until a person decides; this is normal, not an error.
- A call may be denied by policy. A denied call returns an error naming the policy; do not retry it with the same or a disguised input. Explain what you were trying to do and ask the user how to proceed.`
