# Pump Paper Sprint Bot

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only.

Strategy: buys bonding curves that survived a few minutes and show broad,
accelerating buy flow (net inflow, distinct buyers, rising price near its
window high, no dominant wallet), starts small and pyramids into strength up
to a per-position stake, and exits on a hard stop, a trailing stop from peak
close-out value, a flow fade, or a time stop. Tiny probe round trips keep the
run above the 20-coin round-trip guardrail.

Run: `node main.ts` (Node 22.18+). The SDK shim is vendored in
`vendor/makefun-bot.ts`.
