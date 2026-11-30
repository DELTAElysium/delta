# DELTA

https://deltaelysium.xyz · https://x.com/DELTAOnElysium

The derivatives layer for tokenized equities on Elysium. Four products on one ledger, all marked to 40 Hyperliquid perps: 27 stocks, 7 commodities, 3 indices and 3 currencies (oracle price, mark price, hourly funding, read every three seconds).

| | |
| --- | --- |
| **Hooks** `/hooks` | Stock/USDC pools with one hook: the fee is set from the perp basis before a swap, and the pool's stock is shorted on Hyperliquid after it. |
| **Basis vault** `/vault` | Long the stock, short the perp, collect funding. Rebalanced hourly to the five highest-paying names. |
| **Funding rates** `/rates` | fTokens that compound a market's funding, 30-day fixed-for-floating swaps on the rate, and 7-day caps and floors (options) on it. |
| **Leaderboard** `/leaderboard` | Season 1: every address opens with 10,000 USDC and is ranked by account equity. |
| **Position tokens** `/positions` | A leveraged perp position minted as shares: transfer, sell or redeem. |

## Run

```
node server/index.js        # http://localhost:8344
npm test                    # 29 engine tests
```

No dependencies. Node 20 or newer.

## Layout

- `server/engine.js`: the state machine. Pure, no I/O, every formula in one file.
- `server/index.js`: Hyperliquid feed, persistence, HTTP API, static site.
- `client/`: the site. Plain HTML, one stylesheet, one shared script.
- `test/engine.test.js`: accounting tests on a fixed clock.

## Environment

| name | default | |
| --- | --- | --- |
| `PORT` | 8344 | |
| `DATA_PATH` | `./data.json` | ledger file; mount a volume here in production |
| `DELTA_MINT` | empty | token contract address, shown once set |
| `X_URL`, `GH_URL` | empty | header and footer links, hidden until set |
| `CHAIN_ID`, `RPC_URL`, `EXPLORER` | Elysium 99901 | used by the wallet connect |
| `HL_URL`, `HL_DEX` | Hyperliquid info API, `xyz` | price and funding source |

The formulas and the API are documented at `/docs`.
