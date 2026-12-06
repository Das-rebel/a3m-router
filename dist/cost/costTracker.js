"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.CostTracker = exports.createBudgetEnforcer = exports.BudgetExceededError = exports.BudgetEnforcer = void 0;
const costCalc_1 = require("../utils/costCalc");
// Backward-compatible re-exports: BudgetEnforcer was previously duplicated
// here; the canonical (and only) implementation now lives in
// src/cost/budgetEnforcer.ts (USD-denominated budgets).
var budgetEnforcer_1 = require("./budgetEnforcer");
Object.defineProperty(exports, "BudgetEnforcer", { enumerable: true, get: function () { return budgetEnforcer_1.BudgetEnforcer; } });
Object.defineProperty(exports, "BudgetExceededError", { enumerable: true, get: function () { return budgetEnforcer_1.BudgetExceededError; } });
Object.defineProperty(exports, "createBudgetEnforcer", { enumerable: true, get: function () { return budgetEnforcer_1.createBudgetEnforcer; } });
/**
 * Legacy per-model rates — MANUALLY CONFIGURED ESTIMATES, not verified live
 * prices. Kept because these per-model rates are finer-grained than the
 * per-provider defaults in providerConfig.ts (e.g. claude-3-opus is priced
 * separately from claude-3-haiku). Resolution order in calculateCost():
 *   1. this table (per-model estimates),
 *   2. the shared provider catalogue via findRatesForModel() (per-provider),
 *   3. unknown — returned as a flagged unknown result (zeros), NOT a guess.
 * Units: USD per 1,000,000 tokens (canonical; see src/utils/costCalc.ts).
 */
const LEGACY_MODEL_COSTS = {
    'claude-3-5-sonnet-20241022': { input: 3.0, output: 15.0 },
    'claude-3-opus-20240229': { input: 15.0, output: 75.0 },
    'claude-3-sonnet-20240229': { input: 3.0, output: 15.0 },
    'claude-3-haiku-20240307': { input: 0.25, output: 1.25 },
    'gpt-4o': { input: 2.5, output: 10.0 },
    'gpt-4-turbo': { input: 10.0, output: 30.0 },
    'gpt-4': { input: 30.0, output: 60.0 },
    'gpt-3.5-turbo': { input: 0.5, output: 1.5 },
    'gemini-1.5-pro': { input: 1.25, output: 5.0 },
    'gemini-1.5-flash': { input: 0.075, output: 0.3 },
    'llama-3.3-70b-versatile': { input: 0.59, output: 0.79 },
    'llama-3.1-8b-instant': { input: 0.05, output: 0.08 },
    'llama-3.3-70b': { input: 0.1, output: 0.1 },
    'mistral-large-latest': { input: 2.0, output: 6.0 },
    'mistral-small-latest': { input: 0.2, output: 0.6 },
    'grok-2': { input: 2.0, output: 8.0 },
    'grok-2-mini': { input: 0.2, output: 0.8 },
    'openai/gpt-4o': { input: 2.5, output: 10.0 },
    'anthropic/claude-3.5-sonnet': { input: 3.0, output: 15.0 },
    'glm-5': { input: 0.1, output: 0.3 },
    'glm-4': { input: 0.1, output: 0.3 },
};
class CostTracker {
    history = [];
    budgets;
    alerts = [];
    alerts_callback = null;
    daily_reset;
    monthly_reset;
    constructor(budgets = {}) {
        this.budgets = budgets;
        const now = new Date();
        this.daily_reset = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
        this.monthly_reset = new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime();
    }
    /**
     * Calculate cost in USD via the shared canonical module (src/utils/costCalc.ts),
     * so this path and the chat handler agree on units and rates.
     * The returned CostResult carries `known: false` for models with no
     * configured pricing (total 0 — not actual spend). Previously unknown
     * models silently used a fabricated { input: 1.0, output: 5.0 } rate.
     */
    calculateCost(model, input_tokens, output_tokens) {
        const model_key = model.split('/').pop() || model;
        const rates = LEGACY_MODEL_COSTS[model_key] ?? (0, costCalc_1.findRatesForModel)(null, model);
        return (0, costCalc_1.calculateCost)({ inputTokens: input_tokens, outputTokens: output_tokens }, rates);
    }
    record(provider, model, input_tokens, output_tokens) {
        const costs = this.calculateCost(model, input_tokens, output_tokens);
        const snapshot = {
            provider,
            model,
            input_tokens,
            output_tokens,
            input_cost: costs.input,
            output_cost: costs.output,
            total_cost: costs.total,
            timestamp: Date.now(),
        };
        this.history.push(snapshot);
        this.checkBudgets(snapshot);
        return snapshot;
    }
    checkBudgets(snapshot) {
        const summary = this.getSummary();
        const today = new Date().toISOString().split('T')[0];
        const month = today.substring(0, 7);
        if (this.budgets.daily_limit) {
            const daily_cost = summary.daily_costs[today] || 0;
            if (daily_cost >= this.budgets.daily_limit * 0.9) {
                this.emitAlert({ type: 'daily', threshold: this.budgets.daily_limit, current: daily_cost });
            }
        }
        if (this.budgets.monthly_limit) {
            const monthly_cost = summary.monthly_costs[month] || 0;
            if (monthly_cost >= this.budgets.monthly_limit * 0.9) {
                this.emitAlert({ type: 'monthly', threshold: this.budgets.monthly_limit, current: monthly_cost });
            }
        }
        if (this.budgets.per_model_limits) {
            const model_limit = this.budgets.per_model_limits[snapshot.model];
            if (model_limit) {
                const model_cost = summary.by_model[snapshot.model] || 0;
                if (model_cost >= model_limit * 0.9) {
                    this.emitAlert({ type: 'model', threshold: model_limit, current: model_cost, model: snapshot.model });
                }
            }
        }
    }
    emitAlert(alert) {
        const recent = this.alerts.find((a) => a.type === alert.type &&
            a.threshold === alert.threshold &&
            Date.now() - a._emitted_at < 3600000);
        if (recent)
            return;
        alert._emitted_at = Date.now();
        this.alerts.push(alert);
        if (this.alerts_callback) {
            this.alerts_callback(alert);
        }
    }
    onAlert(callback) {
        this.alerts_callback = callback;
    }
    getSummary() {
        const nowMs = Date.now();
        const nowDate = new Date(nowMs);
        if (nowMs >= this.daily_reset) {
            this.daily_reset = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1).getTime();
        }
        if (nowMs >= this.monthly_reset) {
            this.monthly_reset = new Date(nowDate.getFullYear(), nowDate.getMonth() + 1, 1).getTime();
        }
        const by_provider = {};
        const by_model = {};
        const daily_costs = {};
        const monthly_costs = {};
        let total_cost = 0;
        let total_input_tokens = 0;
        let total_output_tokens = 0;
        for (const entry of this.history) {
            total_cost += entry.total_cost;
            total_input_tokens += entry.input_tokens;
            total_output_tokens += entry.output_tokens;
            by_provider[entry.provider] = (by_provider[entry.provider] || 0) + entry.total_cost;
            by_model[entry.model] = (by_model[entry.model] || 0) + entry.total_cost;
            const entry_date = new Date(entry.timestamp).toISOString().split('T')[0];
            const entry_month = entry_date.substring(0, 7);
            daily_costs[entry_date] = (daily_costs[entry_date] || 0) + entry.total_cost;
            monthly_costs[entry_month] = (monthly_costs[entry_month] || 0) + entry.total_cost;
        }
        return {
            total_cost: Math.round(total_cost * 1000000) / 1000000,
            by_provider,
            by_model,
            daily_costs,
            monthly_costs,
            request_count: this.history.length,
            token_count: { input: total_input_tokens, output: total_output_tokens },
            average_cost_per_request: this.history.length > 0
                ? Math.round((total_cost / this.history.length) * 1000000) / 1000000
                : 0,
        };
    }
    getRemainingBudget() {
        const summary = this.getSummary();
        const today = new Date().toISOString().split('T')[0];
        const month = today.substring(0, 7);
        return {
            daily: this.budgets.daily_limit
                ? Math.max(0, this.budgets.daily_limit - (summary.daily_costs[today] || 0))
                : null,
            monthly: this.budgets.monthly_limit
                ? Math.max(0, this.budgets.monthly_limit - (summary.monthly_costs[month] || 0))
                : null,
            per_model: this.budgets.per_model_limits
                ? Object.fromEntries(Object.entries(this.budgets.per_model_limits).map(([model, limit]) => [
                    model,
                    Math.max(0, limit - (summary.by_model[model] || 0)),
                ]))
                : {},
        };
    }
    reset() {
        this.history = [];
        this.alerts = [];
    }
    export() {
        return [...this.history];
    }
    // Alias for getSummary (backward compat)
    getStatus() {
        return this.getSummary();
    }
}
exports.CostTracker = CostTracker;
//# sourceMappingURL=costTracker.js.map