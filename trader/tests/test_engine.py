import copy
import tempfile
import unittest
import threading
from pathlib import Path

import hashlib

from trader.core import Engine, TradeError, Metadata, risk_keys


class Fake:
    def __init__(self):
        self.state = dict(equity=5000, availableBalance=5000, positions=[], orders=[], realized=0)
        self.sent = []
        self.results = {}
        self.timeout = False
        self.protection_fail = False
        self.fill = 1
        self.symbols = {'BTC'}

    def snapshot(self, since, *, include_pnl=True):
        return copy.deepcopy(self.state)

    def metadata(self, symbol):
        if symbol not in self.symbols:
            raise TradeError('Unsupported symbol')
        return Metadata(symbol, '0.001', '0.1', '0.001', '5', 5)

    def price(self, symbol):
        return 100

    def prepare(self, symbol, leverage):
        pass

    def submit(self, order):
        self.sent.append(copy.deepcopy(order))
        if order.get('trigger') and self.protection_fail:
            raise TimeoutError('SECRET')
        if self.timeout:
            raise TimeoutError('SECRET')
        qty = float(order['qty']) * self.fill if not order.get('trigger') else 0
        result = dict(id=str(len(self.sent)), status='filled' if self.fill == 1 else 'canceled', filled=qty, price=100)
        self.results[order['cid']] = result
        return result

    def query(self, symbol, cid, trigger=False):
        return self.results.get(cid)

    def cancel(self, symbol, order_id):
        self.state['orders'] = [o for o in self.state['orders'] if o['id'] != order_id]
        return dict(id=order_id, status='canceled')


def position(size=1, side='long', symbol='BTC'):
    return dict(symbol=symbol, side=side, size=size, notional=size * 100,
                entryPrice=100, markPrice=100, unrealizedPnl=0, liquidationPrice=None, leverage=3)


class EngineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.a, self.b = Fake(), Fake()
        self.now = 1800000000
        self.engine = Engine(Path(self.tmp.name) / 'trades.sqlite', {'binance': self.a, 'hyperliquid': self.b},
                             enabled=True, mode='live', clock=lambda: self.now)

    def tearDown(self):
        self.engine.close()
        self.tmp.cleanup()

    def request(self, **kw):
        return {**dict(clientOrderId='manual-1', venue='binance', symbol='BTC', side='buy', type='market',
                       notional=100, leverage=3), **kw}

    def test_defaults_off_and_status_contract(self):
        other = Engine(Path(self.tmp.name) / 'off.sqlite', {})
        self.assertFalse(other.status()['enabled'])
        self.assertEqual(other.status()['mode'], 'readonly')
        with self.assertRaises(TradeError):
            other.place(self.request())
        other.close()

    def test_ioc_and_idempotency(self):
        first = self.engine.place(self.request())
        self.assertEqual(self.engine.place(self.request()), first)
        self.assertEqual(len(self.a.sent), 1)
        self.assertEqual(self.a.sent[0]['tif'], 'IOC')
        self.assertLessEqual(float(self.a.sent[0]['price']), 101)
        changed = self.request()
        changed['notional'] = 200
        with self.assertRaises(TradeError):
            self.engine.place(changed)

    def test_timeout_queries_never_resubmits_even_after_restart(self):
        self.a.timeout = True
        result = self.engine.place(self.request())
        self.assertEqual(result['status'], 'uncertain')
        self.engine.close()
        self.engine = Engine(Path(self.tmp.name) / 'trades.sqlite', {'binance': self.a, 'hyperliquid': self.b},
                             enabled=True, mode='live', clock=lambda: self.now)
        self.assertEqual(self.engine.place(self.request())['status'], 'uncertain')
        self.assertEqual(len(self.a.sent), 1)
        self.a.results[self.a.sent[0]['cid']] = dict(id='1', status='filled', filled=1, price=100)
        self.assertEqual(self.engine.place(self.request())['status'], 'filled')
        self.assertEqual(len(self.a.sent), 1)

    def test_reduce_fraction_uses_position_and_bypasses_open_limits(self):
        self.a.state['positions'] = [position(20)]
        self.a.state['realized'] = -999
        req = self.request(reduceOnly=True, closeFraction=.5)
        req.update(side='sell', notional=999999)
        self.engine.place(req)
        self.assertEqual(float(self.a.sent[0]['qty']), 10)
        self.assertTrue(self.a.sent[0]['reduceOnly'])

    def test_opposite_open_and_wrong_reduce_rejected(self):
        self.a.state['positions'] = [position(side='short')]
        with self.assertRaises(TradeError):
            self.engine.place(self.request())
        with self.assertRaises(TradeError):
            self.engine.place(self.request(reduceOnly=True, closeFraction=1, clientOrderId2='bad'))

    def test_pending_other_account_counts_in_risk(self):
        self.b.state['orders'] = [dict(id='9', symbol='BTC', side='buy', type='limit', price=100,
                                      size=10, status='open', createdAt=1, reduceOnly=False)]
        with self.assertRaises(TradeError):
            self.engine.place(self.request())

    def test_partial_fill_protected_actual_qty_and_failure_visible(self):
        self.a.fill = .4
        self.a.protection_fail = True
        result = self.engine.place(self.request(stopLossPct=3, takeProfitPct=6))
        self.assertIn('PROTECTION', result['warning'])
        self.assertAlmostEqual(float(self.a.sent[1]['qty']), round(float(self.a.sent[0]['qty']) * .4, 3))
        self.assertTrue(self.a.sent[1]['reduceOnly'])
        self.engine.status()
        self.assertEqual(len(self.a.sent), 3)
        self.assertIn('PROTECTION', self.engine.status()['error'])

    def test_limits_and_validation(self):
        for field, value in [('notional', 501), ('notional', float('nan')), ('leverage', 6),
                             ('leverage', 1.5), ('notional', 1), ('symbol', 'UNKNOWN'),
                             ('stopLossPct', 101), ('reduceOnly', 'yes'), ('closeFraction', .5)]:
            req = self.request()
            req[field] = value
            with self.subTest(field=field, value=value), self.assertRaises(TradeError):
                self.engine.place(req)
        self.assertEqual(self.a.sent, [])

    def test_han_symbols_trade_on_binance_only(self):
        self.a.symbols.add('龙虾')
        self.b.symbols.add('龙虾')
        result = self.engine.place(self.request(symbol='龙虾', stopLossPct=5))
        self.assertEqual((result['status'], self.a.sent[0]['symbol'], self.a.sent[1]['trigger']), ('filled', '龙虾', 'sl'))
        status = self.engine.status()
        self.assertTrue(any(log['symbol'] == '龙虾' for log in status['logs']))
        for venue, symbol in (('hyperliquid', '龙虾'), ('binance', '龙虾USDT!'), ('binance', '龙' * 25), ('binance', '😀'), ('binance', 'ＢＴＣ')):
            req = self.request(clientOrderId='manual-' + str(len(symbol)) + venue, venue=venue, symbol=symbol)
            with self.subTest(venue=venue, symbol=symbol), self.assertRaises(TradeError):
                self.engine.place(req)

    def test_hyperliquid_xyz_symbols_share_exposure_with_binance_tradfi(self):
        self.b.symbols |= {'xyz:NVDA', 'xyz:GOLD'}
        self.a.symbols |= {'NVDA', 'XAU'}
        for venue, symbol in (('binance', 'xyz:NVDA'), ('hyperliquid', 'flx:NVDA'), ('hyperliquid', 'xyz:'), ('hyperliquid', 'xyz:xyz:NVDA')):
            with self.subTest(venue=venue, symbol=symbol), self.assertRaises(TradeError) as caught:
                self.engine.place(self.request(clientOrderId='bad-' + venue, venue=venue, symbol=symbol))
            self.assertEqual(str(caught.exception), 'Invalid symbol')
        result = self.engine.place(self.request(clientOrderId='xyz-ok-1', venue='hyperliquid', symbol='xyz:NVDA', stopLossPct=5, takeProfitPct=5))
        self.assertEqual((result['status'], result['protectionStatus']), ('filled', 'active'))
        self.assertEqual([o['symbol'] for o in self.b.sent], ['xyz:NVDA'] * 3)
        for theirs, ours in (('NVDA', 'xyz:NVDA'), ('XAU', 'xyz:GOLD')):
            self.a.state['positions'] = [position(9, symbol=theirs)]  # 900 USD on Binance
            self.now += 20
            with self.subTest(binance=theirs), self.assertRaises(TradeError) as caught:
                self.engine.place(self.request(clientOrderId='xyz-' + ours[4:], venue='hyperliquid', symbol=ours, notional=200))
            self.assertIn('Symbol exposure', str(caught.exception))

    def venues(self):
        # Binance knows each symbol's class from exchangeInfo; HL from the xyz: prefix.
        classes = {'STX': 'crypto', 'BTC': 'crypto', 'NVDA': 'tradfi', 'SKHYNIX': 'tradfi', 'SAMSUNG': 'tradfi',
                   'SAMSUNGEM': 'tradfi', 'XAU': 'tradfi', 'TSMC': 'tradfi'}
        self.a.asset_class = lambda symbol: classes.get(symbol)
        self.b.asset_class = lambda symbol: 'tradfi' if symbol.startswith('xyz:') else 'crypto'
        self.b.exchange_cid = lambda cid: '0x' + hashlib.sha256(cid.encode()).hexdigest()[:32]
        self.a.symbols |= set(classes)
        self.b.symbols |= {'STX', 'xyz:STX', 'xyz:SKHX', 'xyz:SMSN', 'xyz:NVDA', 'xyz:GOLD', 'xyz:TSM'}

    def test_same_name_crypto_and_stock_never_share_exposure(self):
        self.venues()
        self.assertEqual(risk_keys(self.b, 'xyz:STX'), {'tradfi:STX'})
        self.assertEqual(risk_keys(self.b, 'STX'), {'crypto:STX'})
        self.assertEqual(risk_keys(self.a, 'GONE'), {'crypto:GONE', 'tradfi:GONE'}, 'unknown class over-counts')
        self.a.state['positions'] = [position(9.5, symbol='STX')]  # 950 USD crypto STX
        self.engine.place(self.request(clientOrderId='xyz-stx-1', venue='hyperliquid', symbol='xyz:STX'))
        self.assertEqual(self.b.sent[-1]['symbol'], 'xyz:STX')
        # The 10s duplicate guard also keeps them apart; native STX on HL is the same asset as Binance STX.
        self.engine.place(self.request(clientOrderId='bn-stx-1', symbol='STX', notional=40))
        with self.assertRaises(TradeError) as caught:
            self.engine.place(self.request(clientOrderId='hl-stx-1', venue='hyperliquid', symbol='STX', notional=40))
        self.assertIn('Duplicate', str(caught.exception))

    def test_renamed_stocks_share_one_limit_both_ways(self):
        self.venues()
        pairs = [('SKHYNIX', 'xyz:SKHX'), ('SAMSUNG', 'xyz:SMSN'), ('XAU', 'xyz:GOLD'), ('TSMC', 'xyz:TSM'), ('NVDA', 'xyz:NVDA')]
        for index, (binance, xyz) in enumerate(pairs):
            for held, (venue, symbol) in (((self.b, xyz), ('binance', binance)), ((self.a, binance), ('hyperliquid', xyz))):
                for kind in ('position', 'order'):
                    self.a.state.update(positions=[], orders=[]); self.b.state.update(positions=[], orders=[])
                    if kind == 'position':
                        held[0].state['positions'] = [position(9.5, symbol=held[1])]
                    else:
                        held[0].state['orders'] = [dict(id='7', symbol=held[1], side='buy', type='limit', price=100, markPrice=100,
                                                        size=9.5, status='open', createdAt=1, reduceOnly=False)]
                    self.now += 20
                    with self.subTest(binance=binance, held=held[1], kind=kind), self.assertRaises(TradeError) as caught:
                        self.engine.place(self.request(clientOrderId=f'{index}-{venue}-{kind}', venue=venue, symbol=symbol))
                    self.assertIn('Symbol exposure', str(caught.exception))
        # Recent same-direction request across names, and a same-sounding different issuer.
        self.a.state.update(positions=[], orders=[]); self.b.state.update(positions=[], orders=[])
        self.now += 20
        self.engine.place(self.request(clientOrderId='skhynix-1', symbol='SKHYNIX'))
        with self.assertRaises(TradeError) as caught:
            self.engine.place(self.request(clientOrderId='skhx-dup-1', venue='hyperliquid', symbol='xyz:SKHX'))
        self.assertIn('Duplicate', str(caught.exception))
        self.b.state['positions'] = [position(9.5, symbol='xyz:SMSN')]
        self.engine.place(self.request(clientOrderId='semco-ok-1', symbol='SAMSUNGEM'))  # Samsung Electro-Mechanics

    def test_own_hl_resting_order_counts_once(self):
        self.venues()
        self.engine.limits.update(maxOrderNotional=1000, maxSymbolNotional=1000, maxTotalNotional=1000)
        sent = self.b.sent
        def resting(order):
            sent.append(copy.deepcopy(order))
            return dict(id='55', status='open', filled=0, price=0)
        self.b.submit = resting
        req = self.request(clientOrderId='xyz-limit-1', venue='hyperliquid', symbol='xyz:NVDA', type='limit', limitPrice=100, notional=400)
        self.assertEqual(self.engine.place(req)['status'], 'open')
        plan_cid = sent[-1]['cid']
        listed = dict(id='55', symbol='xyz:NVDA', side='buy', type='limit', price=100, markPrice=100, size=4,
                      status='open', createdAt=1, reduceOnly=False)
        for variant in (dict(clientOrderId=self.b.exchange_cid(plan_cid).upper()), dict(clientOrderId=None), dict(id='other', clientOrderId=self.b.exchange_cid(plan_cid))):
            self.b.state['orders'] = [{**listed, **variant}]
            self.now += 20
            with self.subTest(variant=variant):
                # 400 listed + 600 new = 1000: exactly at both the symbol and total limits.
                self.engine.place(self.request(clientOrderId='bn-nvda-' + str(self.now), symbol='NVDA', notional=600))
                self.a.state['positions'] = []
        # Partially filled and no longer listed: only the unfilled remainder (3 x 100) stays reserved.
        self.engine.db.execute("UPDATE intents SET result=json_set(result,'$.filled',1),state='partial' WHERE cid='xyz-limit-1'")
        self.b.state['orders'] = []
        self.b.state['positions'] = [position(1, symbol='xyz:NVDA')]
        self.now += 20
        self.engine.place(self.request(clientOrderId='bn-nvda-partial', symbol='NVDA', notional=600))
        self.now += 20
        with self.assertRaises(TradeError) as caught:
            self.engine.place(self.request(clientOrderId='bn-nvda-over', symbol='NVDA', notional=601))
        self.assertIn('exposure', str(caught.exception))

    def test_blocked_hl_mode_refuses_opening_but_allows_reduction(self):
        reason = 'Hyperliquid 账户模式为统一账户（Unified），交易服务只支持标准（Standard）模式开仓'
        self.b.prepare = lambda *args: (_ for _ in ()).throw(TradeError(reason, 409))
        self.b.state.update(openBlocked=reason, availableByDex={'': 10, 'xyz': 5})
        with self.assertRaises(TradeError) as caught:
            self.engine.place(self.request(venue='hyperliquid'))
        self.assertEqual(str(caught.exception), reason)
        self.assertEqual(self.b.sent, [])
        self.assertIsNone(self.engine.db.execute('SELECT 1 FROM intents').fetchone(), 'nothing journaled')
        account = next(a for a in self.engine.status()['accounts'] if a['venue'] == 'hyperliquid')
        self.assertEqual((account['openBlocked'], account['availableByDex']), (reason, {'': 10, 'xyz': 5}))
        self.b.state['positions'] = [position(1)]
        result = self.engine.place(self.request(clientOrderId='hl-close-1', venue='hyperliquid', side='sell', reduceOnly=True))
        self.assertEqual((result['status'], self.b.sent[-1]['reduceOnly']), ('filled', True))

    def test_portfolio_first_read_of_day_counts_dividend_funding_despite_profit(self):
        from trader.adapters import BinancePortfolio
        day_start_ms = int(self.engine.day()[1] * 1000)
        a = BinancePortfolio('fake', 'fake')
        a.public = lambda path, params=None: (dict(symbols=[dict(symbol='NVDAUSDT', contractType='TRADIFI_PERPETUAL', status='TRADING',
            quoteAsset='USDT', marginAsset='USDT', filters=[dict(filterType='LOT_SIZE', stepSize='.01', minQty='.01', maxQty='1000'),
            dict(filterType='PRICE_FILTER', tickSize='.01'), dict(filterType='MIN_NOTIONAL', notional='5')])])
            if path.endswith('exchangeInfo') else dict(markPrice='100'))
        incomes = []
        def call(method, path, params=None):
            if path == '/papi/v1/account':
                return dict(accountEquity='4800', totalAvailableBalance='4000')
            if path.endswith('/dual'):
                return dict(dualSidePosition=False)
            if path.endswith('/positionRisk'):  # an open profit must not offset today's losses
                return [dict(symbol='NVDAUSDT', positionAmt='1', markPrice='150', entryPrice='100', unRealizedProfit='50',
                             liquidationPrice='0', leverage='3', positionSide='BOTH')]
            if path.endswith('/income'):
                incomes.append(params)
                self.assertGreaterEqual(params['startTime'], day_start_ms, 'never reads yesterday')
                return [dict(incomeType='REALIZED_PNL', tranId=1, income='-199', asset='USDT', time=day_start_ms + 1),
                        dict(incomeType='SPECIAL_FUNDING_FEE', tranId=1, income='-2', asset='USDT', time=day_start_ms + 2),
                        dict(incomeType='TRANSFER', tranId=2, income='300', asset='USDT', time=day_start_ms + 3)]
            if 'open' in path.lower():
                return []
            raise AssertionError(path)
        a.call = call
        engine = Engine(Path(self.tmp.name) / 'pm.sqlite', {'binance': a}, enabled=True, mode='live', clock=lambda: self.now)
        try:
            with self.assertRaises(TradeError) as caught:
                engine.place(self.request(symbol='NVDA', notional=50))
            self.assertIn('Daily loss', str(caught.exception))
            self.assertEqual(engine.db.execute('SELECT loss FROM daily').fetchone()[0], 201)
            self.assertNotIn('incomeType', incomes[0])
        finally:
            engine.close()

    def test_leverage_ceiling_is_ten(self):
        path = Path(self.tmp.name) / 'ceiling.sqlite'
        engine = Engine(path, {}, limits=dict(maxLeverage=10))
        engine.close()
        with self.assertRaises(TradeError):
            Engine(Path(self.tmp.name) / 'over.sqlite', {}, limits=dict(maxLeverage=11))
        with self.assertRaises(TradeError):
            Engine(Path(self.tmp.name) / 'slip.sqlite', {}, limits=dict(slippagePct=1.5))

    def test_duplicate_and_rate_limits(self):
        self.engine.place(self.request())
        req = self.request()
        req['clientOrderId'] = 'manual-2'
        with self.assertRaises(TradeError):
            self.engine.place(req)
        for i in range(1, 10):
            self.now += 5
            req['side'] = 'sell' if i % 2 else 'buy'
            req['clientOrderId'] = f'rate-id-{i}'
            self.engine.place(req)
        self.now += 5
        req['clientOrderId'] = 'rate-over'
        with self.assertRaises(TradeError):
            self.engine.place(req)

    def test_daily_loss_latches_and_persists(self):
        self.engine.status()
        self.a.state['realized'] = -201
        with self.assertRaises(TradeError):
            self.engine.place(self.request())
        self.a.state['realized'] = 1000
        with self.assertRaises(TradeError):
            self.engine.place(self.request())
        self.now += 86400
        self.a.state['realized'] = 0
        self.engine.place(self.request())

    def test_close_all_explicit_venue_and_reports_partial(self):
        self.a.state['positions'] = [position()]
        self.b.state['positions'] = [position()]
        with self.assertRaises(TradeError):
            self.engine.close_all({})
        result = self.engine.close_all({'venue': 'binance'})
        self.assertFalse(result['ok'])  # fake leaves the position open: never claim flat
        self.assertEqual(self.b.sent, [])
        self.assertTrue(self.a.sent[0]['reduceOnly'])

    def test_protection_recovers_confirmed_fill_after_crash(self):
        result = self.engine.place(self.request(stopLossPct=3))
        self.engine.db.execute('DELETE FROM protections')
        self.engine.db.execute('UPDATE intents SET protected=0')
        self.a.state['positions'] = [position()]
        self.a.sent.clear()
        self.engine.sync()
        self.assertEqual(len(self.a.sent), 1)
        self.assertEqual(self.a.sent[0]['trigger'], 'sl')

    def test_protection_metadata_failure_is_visible_after_actual_fill(self):
        original = self.a.metadata
        def metadata(symbol):
            if self.a.sent:
                raise TimeoutError('SECRET')
            return original(symbol)
        self.a.metadata = metadata
        result = self.engine.place(self.request(stopLossPct=3))
        self.assertIn('PROTECTION', result['protectionError'])

    def test_delayed_limit_fill_gets_protection_once(self):
        self.a.fill = 0
        req = self.request(stopLossPct=3)
        req.update(type='limit', limitPrice=99)
        self.a.submit = lambda order: self.a.sent.append(copy.deepcopy(order)) or dict(id='1', status='open', filled=0, price=0)
        result = self.engine.place(req)
        self.assertIn('PENDING', result['warning'])
        self.a.results[self.a.sent[0]['cid']] = dict(id='1', status='partial', filled=.2, price=99)
        self.engine.status()
        self.assertEqual(len(self.a.sent), 2)
        self.engine.status()
        self.assertEqual(len(self.a.sent), 2)

    def test_concurrent_same_id_submits_once_and_process_lock(self):
        results = []
        threads = [threading.Thread(target=lambda: results.append(self.engine.place(self.request()))) for _ in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(len(results), 4)
        self.assertEqual(len(self.a.sent), 1)
        with self.assertRaises(TradeError):
            Engine(Path(self.tmp.name) / 'trades.sqlite', {})

    def test_same_asset_multiplier_alias_counts_symbol_exposure(self):
        self.b.state['positions'] = [position(10, symbol='kPEPE')]
        self.a.metadata = lambda _: Metadata('1000PEPE', '.001', '.1', '.001', '5', 5)
        req = self.request()
        req['symbol'] = '1000PEPE'
        with self.assertRaises(TradeError):
            self.engine.place(req)

    def test_uncertain_reduce_does_not_repeat_with_new_id(self):
        self.a.state['positions'] = [position()]
        self.a.timeout = True
        req = self.request(reduceOnly=True)
        req['side'] = 'sell'
        self.assertEqual(self.engine.place(req)['status'], 'uncertain')
        req['clientOrderId'] = 'new-close-id'
        with self.assertRaises(TradeError):
            self.engine.place(req)
        self.assertEqual(len(self.a.sent), 1)

    def test_stale_protection_or_opposite_pending_blocks_new_position(self):
        for reduce_only in (True, False):
            self.a.state['orders'] = [dict(id='9', symbol='BTC', side='sell', type='limit', price=100,
                                          size=1, status='open', createdAt=1, reduceOnly=reduce_only)]
            with self.subTest(reduce_only=reduce_only), self.assertRaises(TradeError):
                self.engine.place(self.request())

    def test_total_limit_other_assets_and_unrealized_loss(self):
        self.b.state['positions'] = [position(29.5, symbol='ETH')]
        with self.assertRaisesRegex(TradeError, 'Total'):
            self.engine.place(self.request())
        self.b.state['positions'] = [dict(position(), unrealizedPnl=-201)]
        with self.assertRaisesRegex(TradeError, 'Daily'):
            self.engine.place(self.request())

    def test_close_all_cannot_claim_success_with_uncertain_open_intent(self):
        self.a.timeout = True
        self.engine.place(self.request())
        result = self.engine.close_all({'venue': 'binance'})
        self.assertFalse(result['ok'])

    def test_exposure_uses_mark_for_pending_low_limit_orders(self):
        self.b.state['orders'] = [dict(id='9', symbol='BTC', side='buy', type='limit', price=1,
                                      markPrice=100, size=10, status='open', createdAt=1, reduceOnly=False)]
        with self.assertRaises(TradeError):
            self.engine.place(self.request())

    def test_confirmed_protection_query_resolves_warning_without_resubmission(self):
        self.a.protection_fail = True
        result = self.engine.place(self.request(stopLossPct=3))
        self.assertIn('PROTECTION', result['protectionError'])
        leg = self.a.sent[-1]
        self.a.results[leg['cid']] = dict(id='2', status='open', filled=0, price=0)
        self.engine.sync()
        self.assertIsNone(self.engine.status()['error'])
        result = self.engine.place(self.request(stopLossPct=3))
        self.assertNotIn('protectionError', result)
        self.assertEqual(len(self.a.sent), 2)

    def test_fill_ledger_deduplicates_reconciliation(self):
        self.engine.place(self.request())
        self.engine.status()
        self.engine.place(self.request())
        rows = self.engine.db.execute('SELECT * FROM fills').fetchall()
        self.assertEqual(len(rows), 1)
        self.assertAlmostEqual(rows[0]['quantity'], float(self.a.sent[0]['qty']))
        fill = self.engine.status()['fills'][0]
        self.assertEqual(fill['venue'], 'binance')
        self.assertEqual(fill['symbol'], 'BTC')
        self.assertEqual(fill['side'], 'buy')
        self.assertIsNone(fill['fee'])
        self.assertEqual(set(fill), {'id', 'venue', 'symbol', 'side', 'price', 'size', 'createdAt', 'fee'})

    def test_status_cache_never_used_for_execution_checks(self):
        calls = []
        original = self.a.snapshot
        self.a.snapshot = lambda since, **kw: calls.append(kw) or original(since, **kw)
        self.engine.status()
        self.engine.status()
        self.assertEqual(len(calls), 1)
        self.a.state['positions'] = [position(side='short')]
        with self.assertRaises(TradeError):
            self.engine.place(self.request())
        self.assertEqual(len(calls), 2)
        self.now += 11
        self.assertEqual(self.engine.status()['accounts'][0]['positions'][0]['side'], 'short')

    def test_reduce_and_cancel_do_not_require_income_history(self):
        self.a.state['positions'] = [position()]
        original = self.a.snapshot
        def snapshot(since, *, include_pnl=True):
            if include_pnl:
                raise TimeoutError('history unavailable')
            return original(since)
        self.a.snapshot = snapshot
        req = self.request(reduceOnly=True)
        req['side'] = 'sell'
        self.assertEqual(self.engine.place(req)['status'], 'filled')

    def test_uncertain_protection_acknowledgement_is_never_reported_active(self):
        original = self.a.submit
        def submit(order):
            if order.get('trigger'):
                self.a.sent.append(copy.deepcopy(order))
                return dict(id='', status='uncertain', filled=0, price=0)
            return original(order)
        self.a.submit = submit
        result = self.engine.place(self.request(stopLossPct=3))
        self.assertEqual(result['protectionStatus'], 'uncertain')
        self.assertIn('PROTECTION', result['protectionError'])
        self.engine.status()
        self.assertEqual(len(self.a.sent), 2)

    def test_late_fill_while_readonly_does_not_claim_protection_active(self):
        self.a.timeout = True
        self.engine.place(self.request(stopLossPct=3))
        self.engine.mode = 'readonly'
        self.a.results[self.a.sent[0]['cid']] = dict(id='1', status='filled', filled=.5, price=100)
        status = self.engine.status()
        self.assertIn('PROTECTION', status['error'])
        self.assertEqual(len(self.a.sent), 1)


if __name__ == '__main__':
    unittest.main()
