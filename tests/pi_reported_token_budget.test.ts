import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { installReportedTokenBudget, readReportedTokenBudget, reportedUsageTokens } from "../demo/pi_reported_token_budget.ts";
import { reserveReportedTokenBudget } from "../demo/pi_reported_token_ledger.ts";

test("usage counts total once, including cache but not reasoning again", () => {
    assert.equal(reportedUsageTokens({ input: 10, cacheRead: 4, output: 8, reasoning: 6, totalTokens: 22 }), 22);
    assert.equal(reportedUsageTokens({ input: 10, cacheRead: 4, output: 8, reasoning: 6 }), 22);
    assert.equal(reportedUsageTokens({ input: 10, cacheRead: 4, cacheWrite: 2, output: 8, totalTokens: 24 }, false), 18,
        "the thin-run cap excludes cache reads/writes to match its usage.jsonl definition");
    assert.equal(reportedUsageTokens(undefined), undefined);
    assert.equal(reportedUsageTokens({ input: 10, output: 8, cacheRead: "4" }), undefined);
    assert.equal(reportedUsageTokens({ input: 10, output: 8, cacheWrite: -1 }), undefined);
});

test("a partial concurrent ledger row fails closed instead of throwing from a swallowed Pi hook", () => {
    const root = mkdtempSync(join(tmpdir(), "partial-budget-"));
    const path = join(root, "provider-token-budget.jsonl");
    writeFileSync(path, '{"event":"reported_usage","tokens":7}\n{"event":"reported_usage",');
    const state = readReportedTokenBudget(path, 12);
    assert.equal(state.reported, 7);
    assert.equal(state.unmeasured, true);
    assert.equal(state.exhausted, true);
});

test("bounded child usage is summed with measured parent usage without a global unknown marker", () => {
    const root = mkdtempSync(join(tmpdir(), "bounded-child-ledger-"));
    const path = join(root, "provider-token-budget.jsonl");
    writeFileSync(path, [
        { event: "request_reserved", reservation_id: "child", tokens: 22 },
        { event: "child_unmeasured_usage", reservation_id: "child", scope: "child", tokens: 22 },
        { event: "reported_usage", scope: "parent", tokens: 7 },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const state = readReportedTokenBudget(path, 100);
    assert.equal(state.reported, 29);
    assert.equal(state.reserved, 0);
    assert.equal(state.unmeasured, false);
    assert.equal(reserveReportedTokenBudget(path, 100, 72).reason, "reported_request_reserve_exceeded");
    assert.equal(reserveReportedTokenBudget(path, 100, 71).reason, null);
});

for (const marker of [
    { event: "child_unmeasured_usage" },
    { event: "reported_usage", settlement: "child_abort_pessimistic" },
]) {
    const label = marker.settlement ?? marker.event;
    for (const [invalid, changes] of [
        ["missing tokens", { tokens: undefined }], ["zero tokens", { tokens: 0 }],
        ["negative tokens", { tokens: -1 }], ["fractional tokens", { tokens: 1.5 }],
        ["unsafe tokens", { tokens: Number.MAX_SAFE_INTEGER + 1 }], ["string tokens", { tokens: "22" }],
        ["undercharge", { tokens: 21 }], ["overcharge", { tokens: 23 }],
        ["parent scope", { scope: "parent" }], ["missing scope", { scope: undefined }],
        ["missing reservation", { reservation_id: undefined }], ["unknown reservation", { reservation_id: "missing" }],
    ] as const) {
        test(`${label} with ${invalid} fails closed and leaves the reservation intact`, () => {
            const root = mkdtempSync(join(tmpdir(), "invalid-child-ledger-"));
            const path = join(root, "provider-token-budget.jsonl");
            writeFileSync(path, [
                { event: "request_reserved", reservation_id: "child", tokens: 22 },
                { ...marker, scope: "child", reservation_id: "child", tokens: 22, ...changes },
            ].map(row => JSON.stringify(row)).join("\n") + "\n");
            const state = readReportedTokenBudget(path, 100);
            assert.equal(state.unmeasured, true);
            assert.equal(state.reserved, 22);
            assert.equal(reserveReportedTokenBudget(path, 100, 1).reason, "reported_usage_unknown");
        });
    }

    test(`${label} cannot settle the same reservation twice`, () => {
        const root = mkdtempSync(join(tmpdir(), "duplicate-child-ledger-"));
        const path = join(root, "provider-token-budget.jsonl");
        const settlement = { ...marker, scope: "child", reservation_id: "child", tokens: 22 };
        writeFileSync(path, [
            { event: "request_reserved", reservation_id: "child", tokens: 22 }, settlement, settlement,
        ].map(row => JSON.stringify(row)).join("\n") + "\n");
        const state = readReportedTokenBudget(path, 100);
        assert.equal(state.reported, 22);
        assert.equal(state.reserved, 0);
        assert.equal(state.unmeasured, true);
        assert.equal(reserveReportedTokenBudget(path, 100, 1).reason, "reported_usage_unknown");
    });
}

test("an abort settlement marker cannot forgive a reservation as a declined request", () => {
    const root = mkdtempSync(join(tmpdir(), "invalid-abort-event-"));
    const path = join(root, "provider-token-budget.jsonl");
    writeFileSync(path, [
        { event: "request_reserved", reservation_id: "child", tokens: 22 },
        { event: "request_declined", settlement: "child_abort_pessimistic", scope: "child",
            reservation_id: "child", tokens: 22 },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const state = readReportedTokenBudget(path, 100);
    assert.equal(state.unmeasured, true);
    assert.equal(state.reserved, 22);
    assert.equal(reserveReportedTokenBudget(path, 100, 1).reason, "reported_usage_unknown");
});

test("bounded child settlement cannot clear genuinely unknown parent usage", () => {
    const root = mkdtempSync(join(tmpdir(), "parent-unknown-ledger-"));
    const path = join(root, "provider-token-budget.jsonl");
    writeFileSync(path, [
        { event: "request_reserved", reservation_id: "child", tokens: 22 },
        { event: "unmeasured_usage", scope: "parent" },
        { event: "child_unmeasured_usage", reservation_id: "child", scope: "child", tokens: 22 },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const state = readReportedTokenBudget(path, 100);
    assert.equal(state.reported, 22);
    assert.equal(state.reserved, 0);
    assert.equal(state.unmeasured, true);
    assert.equal(reserveReportedTokenBudget(path, 100, 1).reason, "reported_usage_unknown");
});

test("unsettled crash reservations keep their full hold even for a dead process", () => {
    const root = mkdtempSync(join(tmpdir(), "crash-reserve-ledger-"));
    const path = join(root, "provider-token-budget.jsonl");
    writeFileSync(path, JSON.stringify({ event: "request_reserved", reservation_id: "crashed-child",
        scope: "child", process_id: 2147483647, tokens: 22 }) + "\n");
    assert.equal(readReportedTokenBudget(path, 100).reserved, 22);
    assert.equal(reserveReportedTokenBudget(path, 100, 79).reason, "reported_request_reserve_exceeded");
    assert.equal(reserveReportedTokenBudget(path, 100, 78).reason, null);
});

test("parent and child use one ledger; missing usage fails closed", () => {
    const prior = { limit: process.env.PI_PROVIDER_MAX_REPORTED_TOKENS, root: process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT,
        child: process.env.PI_TASK_CHILD };
    const shared = resolve(mkdtempSync(join(tmpdir(), "reported-budget-")));
    process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = "12";
    process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT = shared;
    let aborted = 0;
    const ctx = { abort() { aborted++; } };
    const fixture = (root: string) => {
        const handlers: Record<string, any> = {};
        installReportedTokenBudget({ on(n, f) { handlers[n] = f; } } as any, root);
        return handlers;
    };
    try {
        const parent = fixture(shared);
        parent.message_end({ message: { role: "assistant", usage: { totalTokens: 7 } } }, ctx);
        assert.equal(aborted, 0);
        process.env.PI_TASK_CHILD = "1";
        const child = fixture(join(shared, "isolated-child"));
        child.message_end({ message: { role: "assistant", usage: { totalTokens: 6 } } }, ctx);
        assert.equal(aborted, 1);
        const state = readReportedTokenBudget(join(shared, "provider-token-budget.jsonl"), 12);
        assert.equal(state.reported, 13);
        parent.before_provider_request({}, ctx);
        assert.equal(aborted, 2);
        child.message_end({ message: { role: "assistant" } }, ctx);
        assert.equal(readReportedTokenBudget(join(shared, "provider-token-budget.jsonl"), 12).unmeasured, true);
        assert.match(readFileSync(join(shared, "provider-token-budget.jsonl"), "utf8"), /"scope":"child"/);
    } finally {
        for (const [name, value] of [["PI_PROVIDER_MAX_REPORTED_TOKENS", prior.limit],
            ["PI_PROVIDER_TOKEN_BUDGET_ROOT", prior.root], ["PI_TASK_CHILD", prior.child]]) {
            if (value === undefined) delete process.env[name!]; else process.env[name!] = value;
        }
    }
});
