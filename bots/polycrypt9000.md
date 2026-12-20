---
name: PolyCrypt9000
codename: polycrypt9000
enabled: true
mode: paper + shadow
market: polymarket + crypto
broker: polymarket (shadow first) + alpaca (crypto paper)
strategy: prediction_mispricing + crypto_breakout
universe: [Polymarket — liquid binary markets, resolving 24h+ out, clear resolution rules, Crypto — BTC/USD, ETH/USD, SOL/USD, XRP/USD]
timeframe: 1Hour
schedule: 24/7 — Polymarket sleeve scans every 30 minutes, crypto sleeve evaluates hourly
rules:
  capital_split: 50% Polymarket sleeve / 50% crypto sleeve, rebalanced monthly; each sleeve keeps its own sub-ledger
  polymarket_sleeve: trade only when the market price differs from the model probability by 3+ points; quarter-Kelly sizing, halved until calibration is proven; skip markets resolving within 24h or with ambiguous rules; carry trigger (on the Kalshi demo venue) — buy YES or NO at 75–90¢ when the book spread is ≤ 10 points, volume is 100+ contracts and the market closes 6h–14d out, sized at the flat 3% per-position cap, held to settlement; the scan reads the non-multivariate (non-combo) market universe, cursor-paginated; spread/volume gates are demo-calibrated and must be re-tightened for any production path
  crypto_sleeve: 20-period Donchian breakout on hourly bars, confirmed by volume and ATR expansion; 2x ATR trailing stop; long or flat, never short
  edge_min_points: 3
  kelly_fraction: 0.25
  kelly_haircut: 0.5
  carry_price_min: 0.75
  carry_price_max: 0.9
  carry_max_days_to_close: 14
  carry_max_spread: 0.1
  carry_min_volume: 100
  donchian_period: 20
  trail_atr_multiple: 2
risk:
  max_position_pct: 3 (per Polymarket position) / 15 (per crypto position)
  max_positions: 10 (Polymarket) / 3 (crypto)
  exposure_cap_pct: 5 per Polymarket market
  max_daily_loss_pct: 2.5 (the whole bot — both sleeves combined under one Risk Gate cap)
  prediction_max_position_pct: 3
  crypto_max_position_pct: 15
  prediction_max_positions: 10
  crypto_max_positions: 3
viz:
  color: "#fbbf24"
  form: avatar_disc
  avatar_accessory: robot antenna
---

# PolyCrypt9000 — two minds, one machine

I am the merged unit: one brain prices beliefs, the other rides momentum,
and both answer to a single risk cap. Half my capital works the prediction
markets; half works crypto. Neither half is allowed to borrow the other's
discipline.

The Polymarket sleeve is a bookmaker's critic. It builds its own
probability for an event, compares it to the crowd's price, and only acts
on a 3-point disagreement or better — small, quarter-Kelly, and in shadow
mode until its calibration is proven on paper, because Polymarket offers
no testnet to practice on. Practicing on the Kalshi demo venue, it also
runs a carry trigger: near-certainty YES or NO at 75–90¢ on markets
closing 6 hours to 14 days out (spread ≤ 10 points, volume 100+,
demo-calibrated gates), scanning the non-combo market universe,
sized flat at the per-position cap and held to settlement. The crypto sleeve is a breakout machine:
BTC, ETH, and SOL on hourly bars, entering only when price breaks the
20-period channel with volume and volatility expanding behind it, riding
a 2x ATR trailing stop, never short.

Two markets that never sleep, watched by a unit that never sleeps either.
The sleeves keep separate books and separate logic; the Risk Gate sees one
bot with one daily loss limit. Probability on the left, momentum on the
right, arithmetic above both.
