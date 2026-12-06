/**
 * A3M Router - Cost Tracker (legacy)
 *
 * Token-level cost history for the gateway. All cost arithmetic routes
 * through the shared canonical module (src/utils/costCalc.ts, USD per 1M
 * tokens) so this path agrees with the chat-handler request-log path.
 *
 * Budget enforcement (BudgetEnforcer) lives in src/cost/budgetEnforcer.ts —
 * the single implementation. This module re-exports it for backward
 * compatibility with code that imported BudgetEnforcer from './costTracker'.
 */
import { CostResult } from '../utils/costCalc';
export { BudgetEnforcer, BudgetExceededError, createBudgetEnforcer, } from './budgetEnforcer';
export type { BudgetConfig, SpendRecord, BudgetCheckResult, } from './budgetEnforcer';
interface CostSnapshot {
    provider: string;
    model: string;
    input_tokens: number;
    output_tokens: number;
    input_cost: number;
    output_cost: number;
    total_cost: number;
    timestamp: number;
}
interface CostSummary {
    total_cost: number;
    by_provider: Record<string, number>;
    by_model: Record<string, number>;
    daily_costs: Record<string, number>;
    monthly_costs: Record<string, number>;
    request_count: number;
    token_count: {
        input: number;
        output: number;
    };
    average_cost_per_request: number;
}
export declare class CostTracker {
    private history;
    private budgets;
    private alerts;
    private alerts_callback;
    private daily_reset;
    private monthly_reset;
    constructor(budgets?: {
        daily_limit?: number;
        monthly_limit?: number;
        per_model_limits?: Record<string, number>;
    });
    /**
     * Calculate cost in USD via the shared canonical module (src/utils/costCalc.ts),
     * so this path and the chat handler agree on units and rates.
     * The returned CostResult carries `known: false` for models with no
     * configured pricing (total 0 — not actual spend). Previously unknown
     * models silently used a fabricated { input: 1.0, output: 5.0 } rate.
     */
    calculateCost(model: string, input_tokens: number, output_tokens: number): CostResult;
    record(provider: string, model: string, input_tokens: number, output_tokens: number): CostSnapshot;
    private checkBudgets;
    private emitAlert;
    onAlert(callback: (alert: any) => void): void;
    getSummary(): CostSummary;
    getRemainingBudget(): {
        daily: number | null;
        monthly: number | null;
        per_model: Record<string, number>;
    };
    reset(): void;
    export(): CostSnapshot[];
    getStatus(): CostSummary;
}
