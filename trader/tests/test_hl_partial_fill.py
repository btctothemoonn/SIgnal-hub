"""PM #79 round 2: Hyperliquid fills between snapshot reads, and account-mode switches mid-day.

Real Engine + real Hyperliquid adapter over the mocked SDK (no network, no keys)."""
import json
import unittest

from trader.core import RISK_DATA_UNAVAILABLE, TradeError
from trader.tests import test_adapters, test_engine

# Module imports only: a TestCase class bound at module level would rerun its whole suite from here.
position = test_engine.position


def hl_position(coin, size, value):
    return dict(position=dict(coin=coin, szi=str(size), positionValue=str(value), entryPx='100', unrealizedPnl='0',
                              leverage=dict(type='isolated', value=3)))


class Rig:
    """An HL buy limit xyz:NVDA 4 x 100 resting as oid 55, then a Binance NVDA opening 11 s later.

    when = 'already-filled': 1 filled before this request (reconcile sees it, positions include it).
            'between-reads': 1 fills after the xyz position read, before the xyz open-orders read.
            'unfilled':      nothing fills."""

    def __init__(self, when, binance_positions):
        self.t = test_engine.EngineTests()
        self.t.setUp()
        self.t.a.symbols.add('NVDA')
        self.t.a.state['positions'] = binance_positions
        self.hl = hl = test_adapters.AdapterTests().hl_with_xyz()
        self.t.engine.adapters['hyperliquid'] = hl
        hl.cloid = hl.exchange_cid
        self.when, self.filled, self.opened, self.cloid = when, False, False, None
        hl.info.all_mids = lambda dex='': {'xyz:NVDA': '100'} if dex == 'xyz' else {'BTC': '100'}
        hl.info.user_funding_history = lambda *args: []
        hl.exchange.reply = dict(status='ok', response=dict(data=dict(statuses=[dict(resting=dict(oid=55))])))
        hl.info.user_state = self.state
        hl.info.frontend_open_orders = self.orders
        hl.info.user_fills_by_time = self.fills
        hl.info.query_order_by_cloid = self.query
        first = self.t.engine.place(self.t.request(clientOrderId='pending-1', venue='hyperliquid', symbol='xyz:NVDA',
                                                   type='limit', limitPrice=100, notional=400))
        assert first['status'] == 'open', first
        self.cloid = hl.exchange_cid(json.loads(self.t.engine.rows()[0]['plan'])['cid'])
        self.opened, self.filled = True, when == 'already-filled'
        self.t.now += 11

    def remaining(self):
        return 4 - int(self.filled)

    def state(self, account, dex=''):
        pos = [hl_position('xyz:NVDA', 1, 100)] if dex == 'xyz' and self.filled else []
        return dict(assetPositions=pos, marginSummary={'accountValue': '2000'}, withdrawable='1000')

    def orders(self, account, dex=''):
        if dex != 'xyz' or not self.opened:
            return []
        if self.when == 'between-reads':
            self.filled = True
        return [dict(oid=55, coin='xyz:NVDA', side='B', limitPx='100', origSz='4', sz=str(self.remaining()),
                     reduceOnly=False, timestamp=1, cloid=self.cloid)]

    def fills(self, *args, **kw):
        return [dict(oid=55, tid=1001, sz='1', px='100', fee='0', closedPnl='0', coin='xyz:NVDA')] if self.filled else []

    def query(self, *args):
        return dict(status='order', order=dict(status='open', order=dict(oid=55, timestamp=1, origSz='4', sz=str(self.remaining()))))

    def open_binance(self, notional):
        return self.t.engine.place(self.t.request(clientOrderId='followup-1', symbol='NVDA', type='limit',
                                                  limitPrice=100, notional=notional))

    def close(self):
        self.t.tearDown()


class PartialFillTests(unittest.TestCase):
    # Every timing ends at the same true exposure: NVDA 600 (Binance 200 + HL 1 filled + 3 resting),
    # total 2,900 in the total-limit case. Limits: 1,000 per symbol, 3,000 total.
    CASES = dict(symbol=(lambda: [position(2, symbol='NVDA')], 400, 'Symbol exposure'),
                 total=(lambda: [position(9, symbol='BTC'), position(8, symbol='ETH'), position(8, symbol='SOL')], 100, 'Total exposure'))

    def test_fill_at_any_point_never_lets_an_opening_exceed_the_limits(self):
        for limit, (positions, room, message) in self.CASES.items():
            for when in ('already-filled', 'between-reads', 'unfilled'):
                with self.subTest(limit=limit, when=when, notional=room + 1):
                    rig = Rig(when, positions())
                    try:
                        with self.assertRaises(TradeError) as error:
                            rig.open_binance(room + 1)
                        self.assertIn(message, str(error.exception))
                        self.assertEqual(rig.t.a.sent, [], 'nothing reaches the exchange')
                    finally:
                        rig.close()
                with self.subTest(limit=limit, when=when, notional=room):
                    rig = Rig(when, positions())
                    try:
                        self.assertEqual(rig.open_binance(room)['status'], 'filled', 'exactly at the limit still opens')
                        self.assertEqual(len(rig.t.a.sent), 1)
                    finally:
                        rig.close()


class ModeSwitchTests(unittest.TestCase):
    def test_switch_to_unified_mid_day_writes_no_drawdown_and_keeps_reductions(self):
        t = test_engine.EngineTests()
        t.setUp()
        try:
            hl = test_adapters.AdapterTests().hl_with_xyz()
            t.engine.adapters['hyperliquid'] = hl
            t.a.state['positions'] = [position(1)]
            t.a.symbols.add('ETH')  # HL already holds 1,000 of BTC: open ETH so only the mode decides
            balances = {'': '1000', 'xyz': '200'}
            native = hl.info.user_state
            hl.info.user_state = lambda account, dex='': {**native(account, dex), 'marginSummary': {'accountValue': balances[dex]}}
            status = t.engine.status()
            baseline = t.engine.db.execute('SELECT baseline, loss FROM daily').fetchone()
            self.assertEqual((baseline[0], baseline[1]), (5000 + 1200, 9))  # fixture: realized -5, unrealized -4
            self.assertIsNone(status['accounts'][0]['openBlocked'])
            # Same day: Hyperliquid switched to Unified; the perp dex balances now read zero.
            hl.info.mode, balances[''], balances['xyz'] = 'unifiedAccount', '0', '0'
            t.now += 11  # past the 10 s status cache
            status = t.engine.status()
            binance = status['accounts'][0]
            self.assertEqual(binance['openBlocked'], RISK_DATA_UNAVAILABLE)
            self.assertIn('统一账户', status['accounts'][1]['openBlocked'])
            self.assertEqual(t.engine.db.execute('SELECT loss FROM daily').fetchone()[0], 9, 'no false 1,200 drawdown')
            with self.assertRaises(TradeError) as error:
                t.engine.place(t.request(clientOrderId='open-binance-1', symbol='ETH'))
            self.assertEqual(str(error.exception), RISK_DATA_UNAVAILABLE)
            self.assertEqual(t.a.sent, [])
            # Reductions and cancels keep working.
            close = t.request(clientOrderId='close-binance-1', side='sell', reduceOnly=True)
            self.assertEqual(t.engine.place(close)['status'], 'filled')
            self.assertTrue(t.a.sent[-1]['reduceOnly'])
            t.a.state['positions'] = [position(1)]
            # Back to Standard with the balance restored: nothing latched, Binance opens again.
            hl.info.mode, balances[''], balances['xyz'] = 'disabled', '1000', '200'
            t.now += 11
            self.assertIsNone(t.engine.status()['accounts'][0]['openBlocked'])
            self.assertEqual(t.engine.place(t.request(clientOrderId='open-binance-2', symbol='ETH'))['status'], 'filled')
            self.assertEqual(t.engine.db.execute('SELECT loss FROM daily').fetchone()[0], 9)
        finally:
            t.tearDown()

    def mid_snapshot_switch(self, existing):
        """Mode reads Standard before the balance reads, then flips to Unified during them (review r3 script)."""
        t = test_engine.EngineTests()
        t.setUp()
        try:
            hl = test_adapters.AdapterTests().hl_with_xyz()
            t.engine.adapters['hyperliquid'] = hl
            t.a.symbols.add('ETH')
            t.a.state['positions'] = [position(1)]
            daily = lambda: [tuple(r) for r in t.engine.db.execute('SELECT baseline, loss FROM daily')]
            if existing:
                t.engine.status()
                t.now += 11
            before = daily()
            read = hl.info.user_state
            def switching(account, dex=''):
                hl.info.mode = 'unifiedAccount'
                return dict(read(account, dex), marginSummary={'accountValue': '0'}, withdrawable='0')
            hl.info.user_state = switching
            with self.assertRaises(TradeError) as error:
                t.engine.place(t.request(clientOrderId='during-switch', symbol='ETH'))
            self.assertEqual(str(error.exception), RISK_DATA_UNAVAILABLE)
            self.assertEqual(t.a.sent, [], 'no opening reaches Binance')
            self.assertEqual(daily(), before, 'nothing written from mid-switch balances')
            # Reductions and cancels still work while the mode reads Unified.
            self.assertEqual(hl.info.mode, 'unifiedAccount')
            self.assertEqual(t.engine.place(t.request(clientOrderId='close-during-switch', side='sell', reduceOnly=True))['status'], 'filled')
            t.engine.cancel(dict(venue='hyperliquid', symbol='xyz:GOLD', orderId='7'))
            self.assertEqual(hl.exchange.sent[-1], ('cancel', 'xyz:GOLD', 7))
            self.assertEqual(daily(), before)
            # Back to Standard for the whole snapshot: opens again, the baseline is the real one.
            hl.info.user_state, hl.info.mode = read, 'disabled'
            t.now += 11
            self.assertEqual(t.engine.place(t.request(clientOrderId='after-switch', symbol='ETH'))['status'], 'filled')
            self.assertEqual(daily(), [(5000 + 1200, 9)])
        finally:
            t.tearDown()

    def test_mode_switch_between_reads_without_baseline(self):
        self.mid_snapshot_switch(existing=False)

    def test_mode_switch_between_reads_keeps_existing_baseline(self):
        self.mid_snapshot_switch(existing=True)

    def test_unknown_mode_also_writes_nothing(self):
        t = test_engine.EngineTests()
        t.setUp()
        try:
            hl = test_adapters.AdapterTests().hl_with_xyz()
            t.engine.adapters['hyperliquid'] = hl
            hl.info.mode = TimeoutError('mode read failed')
            self.assertEqual(t.engine.status()['accounts'][0]['openBlocked'], RISK_DATA_UNAVAILABLE)
            self.assertIsNone(t.engine.db.execute('SELECT 1 FROM daily').fetchone(), 'no baseline from an unknown mode')
        finally:
            t.tearDown()


if __name__ == '__main__':
    unittest.main()
