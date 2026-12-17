# Pump Paper Sprint Bot

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only.

Strategy: ignore launches and mid-curve momentum; buy only late-stage curves
whose real SOL reserve has crossed ~52 SOL (most of the way to completion),
one clip per coin, and exit mechanically at +30% take-profit, -20% stop, or a
1000-slot time stop. Tiny probe round trips on liquid curves keep the run
above the 20-coin round-trip guardrail.

Run: `node main.ts` (Node 22.18+). The SDK shim is vendored in
`vendor/makefun-bot.ts`.
