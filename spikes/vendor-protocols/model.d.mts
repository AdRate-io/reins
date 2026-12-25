import type { BoundModel } from "@reinsjs/core"

interface Cost {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}
export const HY4_COST: Cost
export const GLM_COST: Cost
export function hy4(extra?: Record<string, unknown>): BoundModel
export function glm(extra?: Record<string, unknown>): BoundModel
export function glmAnthropic(extra?: Record<string, unknown>): BoundModel
