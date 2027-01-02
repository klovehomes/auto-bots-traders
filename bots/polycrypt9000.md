---
name: PolyCrypt9000
codename: polycrypt9000
enabled: true
mode: paper + shadow
market: polymarket + crypto
broker: polymarket (shadow first) + alpaca (crypto paper) + coinbase (crypto live, gated)
strategy: prediction_mispricing + crypto_mean_reversion
universe: [Polymarket — liquid binary markets, resolving 24h+ out, clear resolution rules, Crypto — BTC/USD, ETH/USD, SOL/USD, XRP/USD]
timeframe: crypto panel timeframe (preset 1Day, z-only paper)
schedule: 24/7 — Polymarket sleeve scans every 30 minutes, crypto sleeve evaluates once per completed bar of its panel timeframe (preset daily)
rules:
  capital_split: 50% Polymarket sleeve / 50% crypto sleeve, rebalanced monthly; each sleeve keeps its own sub-ledger
  polymarket_sleeve: trade only when the market price differs from the model probability by 3+ points; quarter-Kelly sizing, halved until calibration is proven; skip markets resolving within 24h or with ambiguous rules; carry trigger (on the Kalshi demo venue) — buy YES or NO at 75–90¢ when the book spread is ≤ 10 points, volume is 100+ contracts and the market closes 6h–14d out, sized at the flat 3% per-position cap, held to settlement; the scan reads the non-multivariate (non-combo) market universe, cursor-paginated; spread/volume gates are demo-calibrated and must be re-tightened for any production path
  crypto_sleeve: Snapback-style mean reversion on a panel-chosen timeframe (1h/4h/1d bars; paper preset daily, z-score-only entry — hourly/4h modeled net-negative after Coinbase fees) — evaluates once per completed bar, 24/7; buys dips only in an intact uptrend, sells the snap back (mean overshoot, take profit, stop, or max hold in bars); long or flat, never short; Donchian breakout remains available via the panel toggle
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
  crypto_mean_reversion_enabled: true
  crypto_timeframe: 1d
  crypto_entry_mode: z_only
  crypto_z_entry: -2.0
  crypto_rsi_period: 2
  crypto_rsi_entry: 10
  crypto_mean_period: 20
  crypto_mean_exit_z: 0.5
  crypto_take_profit_pct: 8.1
  crypto_max_hold_hours: 20
  crypto_trend_filter_enabled: true
  crypto_trend_period: 200
  crypto_homing_pigeon_enabled: true
risk:
  max_position_pct: 3 (per Polymarket position) / 15 (per crypto position)
  max_positions: 10 (Polymarket) / 3 (crypto)
  exposure_cap_pct: 5 per Polymarket market
  max_daily_loss_pct: 2.5 (the whole bot — both sleeves combined under one Risk Gate cap)
  prediction_max_position_pct: 3
  crypto_max_position_pct: 15
  prediction_max_positions: 10
  crypto_max_positions: 3
  crypto_stop_loss_pct: 5
  crypto_min_notional: 95
viz:
  color: "#fbbf24"
  form: avatar_disc
  avatar_accessory: robot antenna
---

# PolyCrypt9000 — two minds, one machine

I am the merged unit: one brain prices beliefs, the other buys the
stretch, and both answer to a single risk cap. Half my capital works
the prediction markets; half works crypto. Neither half is allowed
to borrow the other's discipline.

The Polymarket sleeve is a bookmaker's critic. It builds its own
probability for an event, compares it to the crowd's price, and only
acts on a 3-point disagreement or better — small, quarter-Kelly, and
in shadow mode until its calibration is proven on paper, because
Polymarket offers no testnet to practice on. Practicing on the
Kalshi demo venue, it also runs a carry trigger: near-certainty YES
or NO at 75–90¢ on markets closing 6 hours to 14 days out (spread
≤ 10 points, volume 100+, demo-calibrated gates), scanning the
non-combo market universe, sized flat at the per-position cap and
held to settlement.

The crypto sleeve trades Snapback-style mean reversion on a
panel-chosen timeframe — 1-hour, 4-hour, or daily bars, one
decision per completed bar, 24/7, long or flat, never short. The
fast hourly setting from the first build is still there, but the
paper preset is daily bars with z-score-only entry, and the reason
is arithmetic: modeling a year of hourly trading showed the
typical trade making about +0.18% before fees against roughly
1.8% round-trip taker fees at Coinbase's entry tier — the hourly
and 4-hour variants were net-negative after fees in every
configuration tested, while daily z-only was the only variant
positive at entry taker fees over two years (and even it lost in
the most recent year, so it runs in paper to collect its own
record before any live talk). The entry-mode parameter chooses
how the dip signals combine — z-score or RSI, z-score only, RSI
only, or both required — because the RSI leg, Snapback's
oversold trigger, modeled as buying falling knives on daily
crypto bars. Homing pigeon stays its own toggle.

At the preset it only fishes in rising rivers: a dip is an
invitation only while price sits above its 200-day average, the
uptrend intact. Entry fires when a daily close stretches two
standard deviations below its 20-day mean (z-score below −2.0) —
fear overcorrecting, the same rubber band Snapback trades — or
on a confirmed homing-pigeon pattern. It gets out on the snap
back: when price overshoots the 20-day mean by half a standard
deviation (mean exit z 0.5, letting winners run past the mean),
at an 8.1% take profit, at a 5% stop, or after 20 bars held,
whichever comes first. Periods count bars of the chosen
timeframe, and every number is a panel-modifiable parameter
preset to Snapback's values, so the User can retune the stretch —
or dial the timeframe back to the fast hourly pace — without
touching code. Turning the mean-reversion toggle off in the
panel restores the older Donchian breakout mode on the same
timeframe bars — channel break confirmed by volume and ATR
expansion, riding a 2× ATR trailing stop.

On paper the crypto sleeve trades the Alpaca paper account. Live,
it trades spot on Coinbase through the Advanced Trade API — and
only when every gate agrees: the fleet MODE at CONNECTED, this
bot's own mode set to connected, the explicit COINBASE_LIVE_ENABLED
opt-in, and trade-only API keys in the engine environment. Live
buys are sized in dollars and capped by the allocation ceiling —
deployed capital never exceeds the User's allocation, and exits
are never blocked by that ceiling. Sells are always the tracked
quantity the bot itself bought, never the full account balance, so
crypto the User holds personally in the same Coinbase account is
never touched. The kill switch cancels open orders and can
liquidate tracked positions on either venue; it cannot be edited
from the settings panel.

Two markets that never sleep, watched by a unit that never sleeps
either. The sleeves keep separate books and separate logic; the
Risk Gate sees one bot with one daily loss limit. Probability on
the left, the stretch on the right, arithmetic above both.
